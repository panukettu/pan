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

Pan runs on Apple Silicon Macs and x64 Linux. The desktop app needs a Mac.

On Linux, pasting a clipboard image with `⌃v` needs `wl-clipboard` (Wayland) or `xclip` (X11).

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
| `pan serve [-d] [--restart]`                     | host daemon (port 7433; `-d` background, `--restart` to bounce)             |
| `pan --host ALIAS`                               | TUI here, host + agents on SSH alias                                        |
| `pan ls`                                         | list sessions, latest first, short id; `--archived` for archived ones       |
| `pan search "TEXT"`                              | messages containing TEXT (`-p`, `-C`, `-n`)                                 |
| `pan new -p P1,P2 [-w] "TEXT"`                   | start group; agent `profile[/model][@effort]`; `--worktree`, `--read-only`  |
| `pan send ID\|g:GROUP "TEXT"`                    | follow-up to one session or a group                                         |
| `pan show ID -f`                                 | output + live follow                                                        |
| `pan pending` / `pan answer ID p1 allow`         | list / answer permits, prompts, options                                     |
| `pan model\|effort\|perm\|allow ID VALUE`        | model, effort, permission mode, or orchestrator allowed profiles            |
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

To steer by default, set **message during a turn** to `steer` in `/settings` or the desktop **appearance** tab. Enter then steers a running Claude or Codex turn. Use **Queue** on desktop or `/queue TEXT` in either composer to queue a single message. The TUI and desktop each keep their own choice.

Queued messages show above the composer. On desktop each one has **Steer**, edit, move and remove controls. **Steer** sends it into the running turn at once. In the TUI, `⌥q` or `/queue` opens the queue: `↑`/`↓` pick a message, `enter` edits it in the composer, `s` steers with it, `⇧↑`/`⇧↓` move it, `x` removes it, `r` resumes a paused queue and `esc` closes. The unsent draft in the composer comes back after an edit.

Both composers also take `/queue steer` (the first message, or `/queue steer 2`), `/queue edit 2 NEW TEXT`, `/queue up 2`, `/queue down 1` and `/queue remove 2`. Any other text after `/queue` is queued as a message. Editing the text keeps attached images. On desktop, `enter` saves an edit, `⇧enter` adds a line and `esc` cancels. If the message leaves the queue first, your changed text moves to the composer, or stays above it with a **restore** button when the composer holds other text. In the TUI the change is not saved, and `esc` keeps your text in the history, where `↑` recalls it.

Interrupting a turn or encountering an error pauses pending messages. Choose **Resume** or type `/queue resume` to continue. The queue lives on the host while the session is attached. Releasing the session clears it. If the agent's process dies, the transcript shows the unsent messages so you can copy them.

## TUI

`⌥` means Option (Alt), `⇧` means Shift, and `⌃` means Control. In `keybindings.json`, write `opt+`, `shift+`, and `ctrl+`. For example, `⌥⇧e` is `opt+shift+e`.

| key / command                              | does                                                                |
| ------------------------------------------ | ------------------------------------------------------------------- |
| `→` / `enter`, `←` / `esc`                 | write to row, back to list                                          |
| `?`                                        | show keys                                                           |
| `F2`                                       | rename session or category in place                                 |
| `/keybindings`                             | edit local shortcuts and reload on editor exit                      |
| `/new [P1,P2 [TEXT]]`                      | choose profiles or start immediately with a prompt                  |
| `⌥p` / `/chestrator PROMPT`                | panchestrator mode / launch                                         |
| `/handoff [--workers MODE] PROFILE [TEXT]` | continue selected session on another profile                        |
| `/consult P1,P2 [Q]`                       | peers review, answers sent back                                     |
| `/ask [P1,P2] Q`                           | inline answers above composer                                       |
| `/model`, `/effort`, `/perm`, `/allow`     | per-session model, effort, `ask`/`auto`/`full`, or allowed profiles |
| `⌥q` / `/queue [TEXT]`                     | manage queued messages, or queue one                                |
| `⇧tab`                                     | cycle permission mode                                               |
| `⌃f` / `/filter`                           | filter: profile, age (`2d`), `"text"`, count                        |
| `/agent-output [MODE]`                     | set or cycle the agent output mode                                  |
| `/cd`, `/editor`, `/settings [mcp]`        | launch folder, open editor, settings panel                          |
| `⌃x` / `/files`                            | files, Git changes, branch commits; `tab` switches                  |
| `S` / `⌥s` / `/search`                     | search all sessions' messages, `enter` opens match                  |
| `!COMMAND`                                 | shell command on host, streamed panel                               |
| `w` / `⌃g`                                 | next waiting prompt (`/1`, `/2`… or `/answer TEXT`)                 |
| `space` / `⌥space`, `G`, `g`               | mark session, group view, mark group                                |
| `⌥d`, `A`                                  | archive, archived view                                              |
| `c`, `/category`, `/curate`                | categorized view, file, auto-name                                   |
| `⌥t` / `⌃o`, `⌃t`                          | timeline, find in transcript                                        |
| `fn+←` / `fn+→`                            | jump to the start / latest output from the list                     |
| `fn+↑` / `fn+↓`                            | scroll up / down from the list                                      |
| `⌥c` in the timeline                       | copy the full selected step                                         |
| `y` / `/copy`                              | copy latest reply as Markdown (OSC 52)                              |
| `⌃v`                                       | attach clipboard image                                              |
| `⌥j/k`, `⌥h/l`                             | next / prev session, back / forward                                 |
| `⌥u`                                       | cycle usage views                                                   |
| `o` / `O`                                  | native CLI / Rex pane                                               |
| `q`                                        | quit                                                                |

Type `/new` and press Enter to draft a new session in the launch folder. Pan remembers the profiles you picked in this window. It starts with `codex` when available, otherwise the first profile. Use `⌥←→` to step through profiles, `⌥⇧←→` through the profile's models, `⌥⇧↑↓` through the model's efforts and `⇧tab` to cycle launch permissions. `/model NAME` and `/effort LEVEL` set one directly, and `tab` completes them. The panchestrator composer (`⌥p`) takes the same keys and commands for its coordinator. Press `tab` to pick several profiles, move with `←→` or `h/l`, and toggle with `space`. There the model and effort keys change the marked profile; in the draft they change the first. Press `tab`, `enter` or `esc` to return to the draft. In the draft, `⌥enter` adds a line, `esc` keeps the draft for later and `enter` launches.

Use `/new claude@max,codex` to preselect agents, or `/new claude@max,codex review the patch` to launch immediately. Each agent accepts `profile[/model][@effort]`. The prompt and a spinning row for each agent appear as soon as you launch. You can switch sessions while they start. A failed launch restores your draft or keeps it in history.

On a MacBook, press `esc` to leave the composer, then `fn+←` to see the first prompt or `fn+→` to follow the latest output. The `fn` key may have a globe on it.

Set **agent output mode** in TUI `/settings` → General or desktop Settings → Appearance. Each client remembers its own choice. Run `/agent-output` to cycle through the modes and see the new selection, or choose one directly.

- `/agent-output default` shows the normal conversation. This is the initial setting.
- `/agent-output compact` keeps the same transcript and asks the agent for short, plain-language replies following ISO 24495-1:2023. Edit `instructions.compact` on the host to change that guidance. Switching into or out of compact affects the next message you send, even in an open session.
- `/agent-output task-list` pins a scrollable plan or activity count above the conversation, with a clickable row per worker. You see the latest final reply per request, session errors and prompts. Tool failures update the count. Find and Timeline open the full history.

In the timeline, `fn+←` and `fn+→` select the first and last steps. Use `fn+↑` and `fn+↓` to page through a long step. `⌥c` copies the original Markdown even when the step is collapsed. On a group of tool calls it copies every call and its output. Press `enter` to select an individual call.

In `/settings`, the top row marks the active tab with brackets and stays visible while you scroll. Press `tab` to cycle through General, MCP, Providers and Experimental, or `esc` to close settings. Providers lists each CLI's version and models on the connected host. `↑`/`↓` select a CLI, `u` or `enter` updates it on that host, and `r` refreshes.

Use `/keybindings` to open `~/.pan/tui/keybindings.json` in `$VISUAL` or `$EDITOR`, including over SSH. The file stays on the laptop. Each action accepts one shortcut, a list of shortcuts, or `""` to disable it. Omitted actions keep their [defaults](src/tui/default-keybindings.json). Plain letters are case-sensitive and stay available for typing in the composer. `?` or `/help` shows active keys and reports invalid or conflicting bindings.

## Desktop

`pan --desktop` installs and launches `~/Applications/pan.app` (checksum-verified, not notarized). Best with [Erisevka Term](https://github.com/panukettu/erisevka-monospace) installed. For a proportional font, install [Erisevka Sans](https://github.com/panukettu/erisevka-sans) and choose it per area in **Settings → Appearance**. Use **pr** for pull request text and **pr code** for the monospace font in diffs, code blocks and job logs.

| shortcut                        | action                                              |
| ------------------------------- | --------------------------------------------------- |
| `Cmd+P` / `Cmd+Shift+P`         | switch sessions / Command Palette                   |
| `Cmd+N` / `Cmd+B` / `Cmd+R`     | new session, toggle sidebar, refresh                |
| `/help`                         | show shortcuts and slash commands                   |
| `Opt+P`                         | panchestrator                                       |
| `Cmd+Shift+J` / `Cmd+.`         | shell command / interrupt session                   |
| `Ctrl+G` / `Ctrl+Y` / `Ctrl+N`  | next waiting request, accept, deny                  |
| `Opt+J` / `Opt+K`               | next / previous sidebar or PR finder row            |
| `Opt+-`                         | fold or unfold a category, sub-sessions or PR files |
| `Opt+H` / `Opt+L`               | back / forward across sessions and pull requests    |
| `Opt+Space` / `Opt+D` / `Opt+0` | mark, archive or restore, curate                    |
| `F2` / `/rename`                | rename session or category in place                 |
| `Cmd+F` / `Opt+T` / `Cmd+E`     | find, timeline, expand steps                        |
| `Opt+Cmd+F` / `/search`         | search all sessions' messages                       |
| `Cmd+Shift+C`                   | copy last reply                                     |
| `Opt+C` in the timeline         | copy the full selected step                         |
| `Cmd+,`                         | settings, host, providers, keys                     |

**Settings → Appearance → terminal** controls **open in native cli** and terminal editors such as Vim. Choose Terminal (the default), Rex, Ghostty, iTerm, Kitty, WezTerm or Alacritty. Choosing Rex here replaces the separate desktop **open in rex** action. The TUI keeps its `O` shortcut.

You can also enter a macOS `.app` path (quote paths containing spaces), a command with flags, or a template such as `my-term --cwd {cwd} -- {args}`. Pan appends the command arguments to a plain launcher. In a template, `{cwd}` supplies the folder and a standalone `{args}` inserts the individual arguments. Use `{cmd}` for a single shell-quoted command, which includes `cd` when the template omits `{cwd}`.

From the composer or the transcript, `Fn+↑` and `Fn+↓` scroll a page, `Fn+←` jumps to the start and `Fn+→` follows new output. In the timeline, `Fn+←` and `Fn+→` select the first and last steps, and `Fn+↑` and `Fn+↓` page through an expanded step.

The files panel stays open while you write and refreshes after each turn. `Esc` closes it.

`Ctrl+Y`, `Ctrl+N`, `/1` and the palette answer a request only when all of it is in view. Otherwise use the buttons.

`Cmd+[` / `Cmd+]`, `Hyper+A` / `Hyper+D` and mouse buttons 4 / 5 also navigate session and pull request history. `Hyper` = `Ctrl+Opt+Cmd+Shift`.

In `~/.pan/desktop/keybindings.json`, set a command to a shortcut string, an array of shortcuts or `""` to disable it. Omitted commands keep their [defaults](desktop/default-keybindings.json). Remove the obsolete desktop keys `flow.open`, `host.settings` and `session.rex` so the desktop can load your shortcuts. You can move any shortcut from `session.rex` to `session.terminal`.

**Settings → Experimental** and the TUI’s **Experimental** tab share the same three switches for Blind Agent Arena, mascot reactions and the swarm map. All start off. Remote host settings are read-only.

With **Swarm map** enabled, run `/swarm` in any session to see its root and workers. Rings pulse while sessions start or run. A moving dot shows a spawn, send, steer, worker update or handoff between sessions. In the TUI, use `↑`/`↓` or `j`/`k` to select a node and `Enter` to open it. On desktop, click a node or run `/swarm` again to hide the map. `Esc` closes it in either client.

**Settings → Providers** shows each agent CLI's installed version on the connected host, local or SSH, and the models each profile last reported. **Update** runs that CLI's own updater on that host, one at a time, and reports a version change only when the version it reads afterwards differs.

**Mascot reactions** celebrates passing tests and clean Git merges and winces at failed builds for 1.2 seconds. Pan needs a recognizable command with a clear exit status. A leading `cd <path> &&` and `2>&1` are supported. Pipelines are skipped because they can hide the command’s exit code. Five successful tests, builds or merges in a row unlock a quiet sparkle while idle. A failed check, 20 minutes between results, switching sessions or turning reactions off resets the streak. The desktop lake watches all sessions. Inside a session, only that session counts.

## Blind Agent Arena

Enable **Blind Agent Arena** under **Experimental**. In a Git repository, run `/arena claude,codex Add tests for the parser` in either composer or open **A/B** on the desktop toolbar. Use `profile/model@effort` to compare models on the same profile. Each agent starts from the same commit in its own worktree.

Open **A/B** or run `/arena` again to return. Compare the replies and diffs, then use `/arena pick B`, `/arena pick none` or `/arena stop`. On narrow terminals, switch with `/arena A` and `/arena B`. Picking reveals all contestants and keeps the winning session and checkout. Pan never merges the branch. See [arena behavior and API](docs/api.md#blind-agent-arena).

## MCP tools

| tool                                                          | does                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------ |
| `start_sessions`                                              | spawn workers; `agents: [{profile, model?, effort?}]`              |
| `start_arena` / `read_arena` / `pick_arena` / `stop_arena`    | compare worktrees and reveal a choice (experimental)               |
| `list_sessions` / `read_session`                              | list unarchived sessions, read one                                 |
| `search_transcripts`                                          | find text in all sessions' messages (`read_session` `around`)      |
| `send_to_sessions` / `wait_sessions`                          | steer and await workers                                            |
| `configure_session` / `interrupt_session` / `release_session` | adjust, stop, release (archives; a message restores)               |
| `ask_agents` / `handoff`                                      | quick opinion / transfer task                                      |
| `show_review`                                                 | open local changes in desktop's review view                        |
| `classify`                                                    | Jev typed questions → answers + probabilities (`TYPESAFE_API_KEY`) |
| `web_search` / `web_reader`                                   | via `exa` / `zai-*`, `web.provider` primary, auto fallback         |
| `<server>__<tool>`                                            | relayed from configured `mcpServers`                               |

### Sessions on another machine

List SSH aliases in the `remoteHosts` config and agents can start sessions on the pan of those machines: `start_sessions` and `list_sessions` take `host`, and the ids read `HOST/ID` (`m4/claude:0b23…`). Every session tool in the table takes those ids, short ones too (`m4/0b23`). `handoff`, `ask_agents`, `search_transcripts` and images stay on this machine.

A session started there gets its starter's permission mode, but isn't listed under it. Its starter, and any session here that messages it, is told of every turn it finishes and every prompt it opens, whoever asked for it, until it is released. **A message to a session that already exists runs in that session's own mode**, which may allow more than the sender's; the same holds for sessions on this machine.

### Connect an OAuth server

Open `/settings mcp` and press `o` for an OAuth template, or open **Settings → MCP** on desktop. Enter the server and OAuth client details. Select the server and press `l` to sign in through your browser. Press `x` to cancel or sign out.

Connected tools are available to **all sessions using this host's MCP bridge**. Start with the narrowest scopes you need. See [OAuth setup and a read-only Gmail example](docs/api.md#oauth-for-http-mcp-servers).

### Skills for every agent

Put a skill in `~/.pan/skills/<name>/SKILL.md`. Every Claude, Codex and Agy session pan starts then offers it as `/<name>`, whatever its profile. If a Claude command already has that name, pan's is `/pan:<name>`. For Agy, pan adds the folder to `~/.gemini/config/skills.json`, so Agy offers these skills outside pan too. Restart pan after creating the first one.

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
