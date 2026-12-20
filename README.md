# pan

**claude** / **codex** / **antigravity** entrypoint: view, group, and steer sessions, cross-agent handoffs, and usage.

## Install

```sh
curl -fsSL https://2p.gs/pan.sh | bash
```

The default Apple Silicon installer puts core (`pan`, including the CLI and daemon) and the terminal client (`pan-tui`) in `~/.pan/bin`. Run `pan` to open the TUI. Run `pan --desktop` or `pan desktop` for the [desktop app](#desktop). Each client installs on first use if missing. Both clients can use the same running daemon. Closing a client leaves the daemon and sessions running.

For a headless Mac, install just core and start the foreground daemon.

```sh
curl -fsSL https://2p.gs/pan.sh | bash -s -- --core-only
pan serve
```

Connect from another Mac with `pan --host ALIAS` or `PAN_DESKTOP_HOST=ALIAS pan --desktop` over [SSH](#remote-host). To install all three together, pass `--desktop` in place of `--core-only`.

```sh
pan update           # refresh installed components
pan update desktop   # install or update only desktop
pan update tui       # install or update only the terminal client
pan update core      # update the CLI and daemon executable
```

Quit desktop before replacing the app. `pan update` skips current versions. An explicit component update reinstalls that component. Updates leave the running daemon alone. Client versions can differ from core when they share the same protocol. When upgrading from 0.20.2 or earlier, rerun the installer once to get the new launcher and separate TUI. A host from before the split needs a one-time restart. Check `pan version` and wait for active work to finish before using `pan kill`, which stops the host and its sessions. Start `pan serve` again or launch either local client.

The compiled CLI ignores project `.env` and `bunfig.toml` files. Export any environment variables Pan needs in your shell. A custom `PAN_HOME` keeps its own host and sessions. Terminal and Rex can still use the CLI in `~/.pan/bin`.

### Requirements

- [Bun](https://bun.sh)
- `claude`, `codex`, `agy` (signed in)

`pan` drives ToS-compliant vendor interfaces:

- claude-code: stream-json
- openai-codex: app-server
- antigravity: acp

The MCP server `pan` provides:

`ask_agents`, `handoff`, `start_sessions`, `list_sessions`, `read_session`, `send_to_sessions`, `configure_session`, `wait_sessions`, `interrupt_session`, `release_session`, `classify`, `web_search`, `web_reader`, plus any tools relayed from configured `mcpServers` as `<server>__<tool>`. `classify` asks TypeSafe's Jev typed questions (choice, score, noul) about a state and returns the answers with probabilities; it needs `TYPESAFE_API_KEY` and runs on `classifierModel` (`jev-latest`). `web_search` and `web_reader` read their upstream server configs from `mcpServers` (`exa`, `zai-search`, `zai-reader`, defaulting to `$EXA_API_KEY` / `$ZAI_API_KEY` and overridable in `config.json`), with primary selectable in `web.provider` and automatic fallback. `start_sessions` takes `agents: [{profile, model?, effort?}]`, so a worker's first prompt runs on its own model and effort.

**No credentials or agent loops**, but **use at your own risk**; see [docs/architecture.md](docs/architecture.md).

### Examples

```sh
pan                                   # TUI
pan --desktop                         # open desktop, installing if missing
pan --host home-macbook               # TUI here, host + agents on an SSH alias (also `pan tui --host ALIAS`)
pan ls                                # list, latest first, short id
pan new -p claude,codex,agy -w "review src/parser.ts"     # group + watch (1-line/agent)
pan new -p claude@max,codex/gpt-6.2-astra@high "plan it"  # profile[/model][@effort] per agent
pan send g:1a2b3c4d "now write the tests"                 # follow-up to the whole group
pan send 019a2b3c "only you: fix the lint"                # or to one (any unique id prefix)
pan show 6fac96 -f                    # output + live follow (needs host)
pan pending                           # permit/prompt/option ids
pan answer 6fac96 p1 allow            # allow a thing
pan model 6fac96 opus                 # model / effort from the next turn (one session)
pan effort 6fac96 high
pan perm 6fac96 auto                  # permission mode of a running or stopped session; kept on resume
pan rename 6fac96 release notes       # name shown in lists instead of its text; no name clears it
pan archive 6fac96                    # hide session (+ descendants) from default list (`unarchive` restores)
pan curate codex 2d                   # rename matching sessions via handyman (`all` for every unarchived)
pan config --write                    # then "worktree": "worktree" runs each new session in its own git worktree
pan run 6fac96 compact                # a session's own command / skill as a turn
pan handoff 6fac96 agy "execute this plan"               # handoff to another agent
pan consult 6fac96 codex,agy "is this design sound?"      # claude consults codex/agy
pan chestrator "split and implement feature X"            # orchestrator session coordinating workers (-p, -m, --max-agents, --no-wait)
pan usage                             # check usages
pan ask -p codex,claude "why is the sky blue"             # 1shots
pan img a red paper boat on a pond    # 1shot gfx -> ~/.pan/img (-p agy|openrouter)
pan open 019a2b3c                     # native cli
pan config                            # config with defaults; --write saves, --edit opens in $VISUAL/$EDITOR
pan help                              # duping: `pan ls --help`
pan version                           # pan + running host version (also -v, --version)
pan kill                              # stop the host and its sessions
pan vscode                            # add pan to VS Code's remote agent hosts (also `setup`; `remove`, `status`)
```

### Info

- `ls` states: ● live | ▶ running | ? waiting for you | ◆ open in its CLI (foreground or background) | · not attached.
- `ID`: short unique native ID, interchangeable with `provider:id`.
- Output: colored text for humans (24-bit when `COLORTERM` is `truecolor` or `24bit`, fallback 256 colors); pipes are plaintext. `NO_COLOR` turns color off; `FORCE_COLOR` forces it (`FORCE_COLOR=0` off). Scripts use `--json` (`ls`, `pending`, `profiles`, `groups`, `usage`); profile `env` literals print as `"***"` (`"$NAME"` and `""` as written).
- Daemon: session commands and `pan serve` start a single daemon (port 7433, logs `~/.pan/daemon.log`). It keeps sessions alive after the TUI or CLI exits, and authenticates clients with a per-start bearer token (`~/.pan/daemon.json`, mode 0600).
- VS Code: `pan vscode [setup|remove|status] [--settings PATH] [--name NAME] [--port PORT]` edits VS Code's user `settings.json` (JSONC, comments kept). `setup` (default) sets `chat.remoteAgentHostsEnabled` and upserts `{address: "127.0.0.1:<port>/ahp", name: "pan", connectionToken}` in `chat.remoteAgentHosts` and `chat.workspaceRemoteAgentHosts`; the token is `~/.pan/ahp-token` (mode 0600, created on first use, kept across restarts). `remove` drops only that entry; `status` shows the entries, whether the token matches and whether `pan serve` is running. `pan serve` then serves VS Code's Agents window over AHP 1.0.0 on `/ahp`: pan profiles and Panchestrator as agents, pan sessions as chats, and host file access.
- Docs: [docs/api.md](docs/api.md), config: [docs/api.md#config](docs/api.md#config-panconfigjson-pan_home-to-move-it).

### TUI

Plain `pan` opens the host TUI (OpenTUI).

- List:
  - States: ● live | ⠹ running | ◆ open elsewhere | ? waiting for you | ✓ marked.
  - Row columns: age, profile, short ID (as `pan` commands take it), name or latest message (32 cells), and folder (24 cells) flush right against the model at the row's end (or the row's end with no model). When short of room, columns drop in order: model, ID, folder, then age.
  - Context use: the model's background fills with context usage (purple, yellow from 50%, red from 80%). A Claude transcript has no window size, so `pan` uses the last seen window for the session or its model.
  - Hierarchy and live activity: a session started from another (Claude sub-agent, panchestrator worker) lists indented under it with depth-aware tree connectors (`├─ `, `└─ `, `│  `), while a handoff lists beside its source; orchestrator sessions carry `◈`. While working (`running` / `waiting`), the title column shows live activity (e.g. `Editing app.ts`, `waiting: Bash`) and unselected working rows get a green tint by default; when idle, it reverts to the name or latest message. A Claude sub-agent goes by its description; its transcript opens like any session's but takes no messages.
  - Set `sessionBackgrounds` in `config.json` to change any list background. Category headers use an amber background with a name-based accent. Working rows are green and the selected row is blue. Idle sessions use the terminal background. Each color takes `#RRGGBB` or `"none"`. Category names are bold only while a member is working or waiting.
  - Archive: `opt+d` (`∂`, list and composer) archives the marked or selected session along with its descendants, hiding them from the sessions and groups views. `A` toggles the archived view (`A` or `esc` returns), where `opt+d` unarchives.
  - Top border: the `sessions (N)` title at the left (also `shown/total · filter "…"` when filtered), and at the right `folder@branch` of where new sessions start (set by `/cd`).
- Usage panel.
- Live transcript. Your messages and the divider above each reply show local time (`HH:MM:SS`) on the right when available. Older messages also show the date when space permits.
- Info line in the composer's top border: `profile · folder@branch · name` for the target. The profile is in its provider's color and the name or latest message in its own. `folder@branch` is the selected session's folder (where new sessions start with none selected or in panchestrator mode; `repo/worktree` in a worktree), with `●` dirty, `↑`ahead, `↓`behind. With marks, `folder@branch · 3 marked`. At the right end: `↓ new output · end` while scrolled up, then the target's state (`⠹ running 12s`).
- Notices (`copied 14 chars`, errors, `sent to N sessions`) sit at the right of the composer's bottom border.
- Composer.
- The status line starts with the selected session’s permission mode, the default for new sessions if none is selected, or the launch permissions in panchestrator mode. It also shows sleep prevention, connection warnings, `⚑ N waiting`, the selected session’s `[model@effort]` with context fill, and key hints for the current focus.
- `composerStyle` in the config picks another layout for the above (default `"classic"`). The others show the same things arranged differently: the target's profile, model with context fill (`model@effort 46%`), and permission mode as text or chips; notices and alerts go before the key hints.
  - `docked`: one full-width panel with the mascot inside. `folder@branch` and the state sit in the top border; a divider separates the model, permission mode, profile, and name from the draft; the key hints sit in the bottom border.
  - `docked-chips`: the panel with chips and the name in the top border, and `folder@branch` and the key hints in the bottom border.
  - `docked-tinted`: the `docked` panel without the divider, with the draft on a tinted block.
  - `docked-borders`: the panel with `folder@branch` in its top border, the model, permission mode, profile, and name in its bottom border, and the key hints under it.
  - `chips-border`: chips and the name in the box's top border, with `folder@branch` and the key hints under it.
  - `chips-toolbar`: the name above the box, the chips and folder in a toolbar inside it, and the key hints in its bottom border.
  - `chips-soft`: tinted chips and the name above the box, with `folder@branch` and the key hints in its bottom border.
- Focus and navigation:
  - Typing sends to the marked or selected sessions.
  - `→` / `enter` on a row writes to it; `←` in an empty composer (or `esc`) returns to the list; clicking selects a row or the composer.
  - A colored border marks the focused box.
  - `/` on the list starts a command; `ctrl+f` opens the filter; `shift+tab` steps `/perm` (`ask` → `auto` → `full`) for the selected session and new sessions. `ctrl+f` and `shift+tab` also work in the composer.

#### Commands

- `?`: shows keys (`?` / `esc` to close).
- `/new claude,codex,agy TEXT`: starts a group with `permissions` from `/perm`. An agent written `profile/model@effort` (either part optional, e.g. `codex/gpt-6.2-astra@high`) runs its first prompt on that model and effort; one its profile doesn't offer fails, naming the ones it offers.
- `opt+p` (`π`) / `/chestrator PROMPT`: launches a panchestrator session in the cwd. `opt+p` switches the composer to panchestrator mode with its own draft (`shift+tab` cycles launch permissions, `opt+↑` / `opt+↓` or `hyper+↑` / `hyper+↓` sets max agents, `enter` launches and auto-expands workers, `esc` cancels).
- `/handoff PROFILE [TEXT]`: continues the selected session's task in a new session on `PROFILE`, in the same folder
  (its worktree, if it has one). The first message carries the transcript (up to `handoffChars` verbatim, with earlier overflow summarized by `handyman`), `git status`, and
  `TEXT` as the task (default: continue where the previous agent left off). The new session starts in the `/perm` mode,
  lists beside its source (under the source's parent, if any), and gets selected.
- `/consult P1,P2 [QUESTION]`: asks the named profiles, with the selected session's transcript (up to `consultChars`), then sends
  their answers back to that session as a message (`N/M peers answered`). Without `QUESTION` they review the approach
  so far. CLI: `pan consult ID P1,P2 "QUESTION"`.
- `/ask [P1,P2] QUESTION`: answers from the named profiles, else `askProfile`, rendered as markdown above the composer while the transcript stays visible. `ctrl+y` dismisses it and deletes its session (also when `pan` quits); `opt+o` (`œ`) continues (lists its session); `opt+shift+o` (`Œ`) opens (lists and selects it). `opt+shift+o` sent as meta is `ESC O`, which terminals use as a key prefix, so type `Œ` or use the kitty protocol.
- `/img PROMPT`: generates an image into `img.dir` via `img.provider` (`openrouter` or `agy`'s `image-generator` subagent).
- `/cd [DIR]`: sets the folder new sessions start in (`/new`, `/ask`, `/chestrator`), relative to the current one; `~`
  works, and no `DIR` means home. The list's top border `folder@branch` follows it.
- `/editor` opens the composer's folder: the selected session's, including its Git worktree when it has one. With no
  selection or if that folder is missing, it opens the TUI's current folder (set by `/cd`). Pan uses `$VISUAL`, then `$EDITOR`,
  then `vi`. The TUI resumes when you quit a terminal editor or as soon as a GUI launcher returns.
- `/rename [NAME]`: sets the selected session's name (shown in the list instead of its latest message); omit `NAME` to clear it.
- `/curate FILTER|all`: asks the `handyman` model for a short name for each matching (non-archived) session using the same syntax as `/filter` (`all` targets every unarchived session) and applies it via `rename`; `instructions.curator` in `config.json` sets the naming instructions. With `TYPESAFE_API_KEY` set, the TUI's curator also files uncategorized sessions: Jev picks among the existing categories (or none) from the session's title, new name, folder and the user's latest messages, following `instructions.category`. When none fits, a new category the handyman names is made. `opt+0` (`≈`) curates the marked sessions, the selected category's, or the selected session. CLI: `pan curate FILTER|all` (names only).
- `/category NAME|--clear`: puts the marked sessions (else the selected category's or session) in category `NAME`; `--clear` takes them out, which deletes a category once empty. `/rename NAME` on a selected category renames it (an existing name merges them). `c` in the sessions list toggles the categorized view: categories first, collapsed with a count (`-` / `opt+-` opens one), their sessions under them, uncategorized sessions after. Selecting a category lists its sessions; enter writes to all of them, space marks them. `/color [COLOR]` pairs a bright label with a dark background for the selected category (`default` restores its automatic accent and configured background, `slate`, `none`, `purple`, `blue`, `cyan`, `green`, `yellow`, `orange`, `red`); alone it steps to the next. The TUI keeps its categories, colors and view in `~/.pan/tui.json`.
- `/filter` (`ctrl+f`): combines terms (`/filter` alone clears the list's filter):
  - Profile or provider (`codex`, `work,agy`): keeps matching sessions.
  - Age (`m`, `h`, `d`, `w`): keeps sessions active within it, including its last unit (`12h`: under 13 hours; `2d`: under 3 days).
  - Quoted text (`"my phrase"`, `"--json"`): matches literally.
  - Bare number: keeps that many most recent sessions (including sub-sessions; groups in the groups view), applied after other terms (`/filter codex 10`).
  - Remaining words: name, title, latest message, folder, or profile must contain all of them (e.g. `/filter codex 2d`).
  - Defaults: `--set-default agy 12h` applies a filter and saves it as `filter` in config so the list starts with it; `--clear-default` drops the saved default; `--clear` clears both.
- `o`: opens the session in its own CLI.
- `O`: in Rex, opens it in its own CLI in a pane beside `pan` (`pan open ID`) while `pan` keeps running.
- `/model NAME`, `/effort LEVEL`: sets the selected session's model or reasoning effort from its next turn (one session per call; a group needs one per session). Checked against what the session offers (claude: its `initialize` models, effort low…max; codex: `model/list`; agy: its config options); a refusal names the ones offered.
- `/perm ask|auto|full`: sets the selected session's permission mode (running or not; kept on resume) and the mode new sessions start in.
- `/NAME ARGS`: runs one of the selected session's own commands or skills (claude slash commands, codex skills + `/compact`, agy commands) as a turn; suggested after `pan`'s own. `//NAME` sends it even when `pan` has a command of that name or the session doesn't list it.
- `/amphetamine [on|off]`: toggles keeping macOS awake via `caffeinate -dimsu`, and blocks lid-closed sleep via `pmset -a disablesleep 1/0` when a passwordless sudoers rule is configured. Sleep restores automatically on toggle-off or daemon exit/crash. Shows `⚡ awake` / `⚡ awake+lid` in the status line (CLI: `pan amphetamine [on|off|status]`).
- `/settings [mcp]` opens a panel in place of the transcript. Use ↑↓ to pick a row, ←→ to change it, `tab` to switch between general and MCP servers, and esc to close. Changes apply immediately and are saved to `config.json`.
  - This machine controls `composerStyle`, `panLocation` and `listRefreshMs`. Host settings and MCP servers are read-only on a [remote host](#remote-host).
  - The host controls `worktree`, `worktreeCleanup`, `permissions`, `askProfile`, `handoffChars`, `consultChars`, `img.provider`, `img.aspectRatio` and `web.provider`.
  - The `mcp` tab (`/settings mcp`) lists configured `mcpServers` with env readiness, shows the selected server's details, deletes custom entries or resets overridden defaults (`d`), and adds/edits entries in `$VISUAL`/`$EDITOR` (`a`/`e`) with live reload.
  - `panchestrator` and `handyman` each have their own `profile`, `model` and `effort`. Changing profile resets both choices. Models come from the profile's last run. Choosing a model clears an unsupported effort. Choose `default` to let the profile decide.
  - `panchestrator.permissions`, `panchestrator.maxAgents` and `panchestrator.worktree` control orchestrator permissions and workers. Handyman settings apply to the next curation, prompt enhancement or handoff summary.
- `/version`: shows TUI and host version.

#### Prompts

- Prompts for the selected session appear above the composer (max 3 lines of detail; the info line under it names the session), e.g. `⚠ run Bash`, `? Which database?`.
- Pick options with `/1`, `/2`, …, `/10`, … or the ctrl shortcut beside an option (`/1 Allow ctrl+y /2 Deny ctrl+n`), or reply free-text with `/answer TEXT`.
- Other sessions awaiting input list below (`profile · title, count`).
- `w` (or `ctrl+g`, also in the composer) jumps to the next prompt.
- Waiting prompts also show as `⚑ N waiting` and in the terminal title as `pan · N waiting`.
- New prompts ring the bell unless focused.
- Terminals answering the OSC 7501 query (Rex) receive `pan`'s status: `blocked` (permission or question, naming the sessions), `working`, `error` (failed turn), and `done` once everything is quiet again.

#### Composer

The info line above names the target; the composer stays empty (suggesting `/new` when there is no session). Sending to several sessions notes `sent to N sessions`.

- Pasted text keeps its lines, `alt+enter` adds a line, and the composer supports at most 4 rows.
- Images: `ctrl+v` attaches the clipboard's image (a screenshot on macOS); image files dropped on the terminal (or their absolute paths pasted) attach instead of inserting text. They show as `▣ name.png` above the composer and send with the next message, `/new`, or `/ask`; `⌫` in an empty composer drops the last attachment. Other dropped files stay as paths in the text for the agent to read.
- `↑` on the first line / `↓` on the last line recall sent lines.
- `ctrl+r` from the composer or list searches prompts and commands sent during this TUI run, newest first. Type to filter, then use `ctrl+r` or `↑` for older matches and `↓` for newer ones. `enter` recalls the full text for editing. `esc` returns to your draft.
- Typing `/` suggests commands with descriptions (`pan`'s own first, then the selected session's).
- `tab` completes commands, and after `/model ` or `/effort ` completes the selected session's models or its model's efforts (listed as you type).
- `opt+a` selects the whole draft (`opt+c` copies it, backspace clears it).
- `shift+opt+e` (`É`) rewrites the drafted prompt via the `handyman` model and shows an `enhanced prompt` review panel above the composer (`ctrl+y` keeps it, `ctrl+n` restores the original draft; editing or submitting keeps it).
- `opt+d` (`∂`) archives the marked or selected session (unarchives in the archived view).
- `!COMMAND` runs a shell command on the host as the host user in the composer's folder (the one in the info line). Its output streams into a panel above the composer (the last 8 rows, `(+N earlier)` above them) while the TUI stays usable; one runs at a time. The panel ends with `exit N`, `signal …`, `cancelled` or `error`. `esc` cancels a running command; `ctrl+y` or `esc` dismisses a finished one; `opt+o` (`œ`) opens its full output in the transcript's place. Output is capped at 256 KiB (`truncated`). Afterwards the branches are read again. Offline, the draft stays; a command never sent (or sent without a reply) gets its draft back.
- Each session keeps its own unsent draft when switching sessions.
- `opt+j` / `opt+k` select the session below / above. `opt+h` / `opt+l` go back / forward through the sessions selected this run. These keys work in the composer, list, and timeline.
- `opt+-` expands / collapses the selected session's sub-agents (`-` in the list).
- `opt+space` marks / unmarks the selected session for a shared message (`space` in the list).
- At 80 columns by 22 rows or larger, an animated pan mascot sits to the left of the composer (inside its panel in the `docked` styles); `"panLocation": "right"` in the config moves it to the right. It starts `happy`.
  - After the first interaction, the mascot shows `inspecting` in the list. In the composer it looks `confused` if a target’s latest reply ends in `?` and `happy` otherwise. After more than 5 idle minutes it switches to `sleeping`.
  - Drafting `/new` shows `happy`. Drafting `/chestrator` or entering panchestrator mode shows `orchestrating`. Pending prompts, `/ask`, and `/consult` show `confused`. In-flight handyman requests (`/curate`, prompt enhance) show `handyman`.
  - Typing or pasting a new `?` flashes `confused` for 3 seconds. Restoring a draft or recalling history skips the flash. Two or more consecutive exclamation marks (`!!`) in the draft show `angry`.
  - During a turn the mascot starts `cooking`, looks `confused` after 2 minutes, and gets `angry` after 5 minutes. The third failed tool call in a turn and each subsequent failure flash `angry` for 3 seconds.

#### Copy

- `y` in the list or `/copy` in the composer copies the selected session's latest nonempty assistant reply as original Markdown via OSC 52, including text off screen. During streaming it copies the text received so far. `/copy 2` copies the previous reply, and so on. Use `//copy` for a provider's own command.
- Dragging over text (e.g. the transcript) selects it and copies on release via OSC 52 (some terminals require enabling clipboard writes). `opt+c` copies a selection again.
- Option shortcuts work whether the terminal sends Option as meta or types the Finnish Mac layout character (`opt+a` ``, `opt+c` `ç`, `opt+d` `∂`, `shift+opt+e` `É`, `opt+u` `ü`, `opt+j` `√`, `opt+k` `ª`, `opt+h` `˛`, `opt+l` `ﬁ`, `opt+o` `œ`, `opt+shift+o` `Œ`, `opt+p` `π`, `opt+t` `†`, `opt+-` `–`, `opt+0` `≈`, `opt+space` NBSP).

#### Output / thinking

- `alt+t` (`opt+t` on Mac) or `ctrl+o` toggles the compact timeline from the composer or list. You can also press `t` in the list or run `/timeline`. Tool call runs collapse to a single `N tool calls` row by default (`enter` opens one run, `e` toggles individual tool calls). Switching sessions with `opt+h/j/k/l` keeps the timeline open at the new session's latest step.
- Each row previews a message, thought, tool call, or notice. Runs of more than six calls show the first and last two with a count of hidden calls and failures.
- Use `↑↓` or `k`/`j` to move and `enter` to reveal hidden calls or toggle the selected step's details. `pgup`/`pgdn` page through the list or an open step. `home` goes to the first step and `end` follows new steps. `esc` returns to the transcript with your draft intact.
- `f` in the list or `ctrl+t` from either pane finds literal text in the displayed transcript, ignoring case. `enter` or `↑` goes to the next older match, `↓` or `shift+enter` goes newer, and `esc` closes search at the match. `end` in the list returns to live output. Expand with `e` before searching for hidden tool output.
- While searching or browsing the timeline, the status line still shows waiting requests. Press `esc` or `ctrl+c` to close the panel and see the request and its answer keys.
- Work between messages collapses to the latest thought and one row per run of similar calls (`✓ Explored 3 files, 1 search  a.ts · b.ts · TODO`, `✓ Ran 2 commands  make · ls`, `✓ Edited 1 file  plan.md`). A failed call shows its input and first + last lines. `e` expands / collapses every call and thought for the selected session.
- Groups: `G` toggles group view (`space` marks a group for input; `enter` marks and opens the composer). In the sessions view, `g` marks the selected session's group.

#### Layout / misc

- Layout follows terminal size.
- List pane height equals its rows (max 42% of the screen).
- The usage panel shrinks below 130 columns; below 100 columns it moves above the sessions with a source's windows side by side, wrapping under its label. Window labels too long for the side panel get their own row.
- `opt+u` steps through usage views: panel → one-line summary in the sessions box's bottom border → no usage → panel. Without enough rows for the panel, the summary moves to the border automatically.
- On narrow screens the status line prioritizes alerts, the model bracket, and the first two key hints. The info line prioritizes the profile and name.
- `q` in the list or `ctrl+c` outside search and the timeline quits.

### desktop

Install Erisevka Term locally for the intended typography. Each local launch opens a new window for the current folder. The CLI installs `~/Applications/pan.app` from the published desktop tag and verifies the SHA-256 checksum, bundle identity, version and ad hoc signature. The app has no Apple notarization.

To run from source, use `bun install` and `bun install --cwd desktop` once. The desktop project pins Electrobun 2.0.8, which downloads Hutch 0.31.0 on first build. With the Pan daemon running (`bun run serve` in another terminal if needed), launch with `bun run desktop`. The client uses `PAN_HOME` when set. Closing the window leaves the daemon and regular sessions running. Pan remembers the window’s position and size on the same display.

- **start** — choose **+ new** or **+ panchestrate** at the top of the sidebar. For a regular session, choose one or more profiles under the title. Open a selected profile’s menu to choose a model and effort for its first turn. The menu uses the last list that profile reported to the host. If no list is available, type the model and effort directly. Choose the folder and permissions at the prompt. Enter sends, including follow-ups while an agent is working. If an approval or question is waiting, answer it before sending the next message. Shift+Enter adds a line. The Git prompt shows the branch or detached commit, dirty state and upstream counts.
- **organize** — expand children, switch between sessions, groups and the archive, or right-click a row to rename, file, curate or archive it. Archiving includes descendants. Mark several sessions or a group to send one message to all of them. Switching into or out of the archive clears marks. Refresh the list beside the categories toggle or press `Cmd+R`. The filter at the foot of the sidebar accepts the [TUI syntax](#commands), including `codex 2d "phrase" 10`. Choose **save** to set the default filter. Clearing the search field returns to that default. Choose **default ×** to remove it. Use `Opt+J` and `Opt+K` to step through visible sessions and category headers. Stopping on a header keeps the current thread open. Press `Opt+-` to toggle that category. Selecting a parent keeps its sub-sessions folded until you open them with the count button or `Opt+-`. On a child with no sub-sessions, `Opt+-` folds its parent and selects it. Right-click a session and open **category** to pick a folder, create one or uncategorize. A check shows the current folder. Right-click a marked session to move all marked roots together. Filing opens the destination category. In groups and the archive, the category appears beside the session’s profile. Pick a color when creating it, change it in the category’s context menu or use `/color [color]` on a session in it. Curation files uncategorized roots immediately when the host has `TYPESAFE_API_KEY`. Desktop categories, colors and saved filters stay in the app on this Mac, separately for each host. Names, groups and archive changes are shared with the host.
- **files** — on hosts advertising the `files` capability, open the folder icon between workflows and more actions to browse the selected session’s working folder or the new session’s launch folder. In a Git working tree, **changes** shows staged, unstaged and untracked files under that folder. Select a path to preview text or its diff. Refresh updates the listing and preview. The browser is read-only, skips symbolic links and limits text and diff previews to 256 KiB. It works over SSH too.
- **appearance** — open settings with `Cmd+,` to choose a theme and Erisevka Term width variant (default, semi-extended, extended, semi-condensed, condensed). Set size (11–24 px), line height and weight (regular, book, medium, semibold, bold) separately for the sidebar, composer, transcript and other controls. Choose terminal (default), compact for an inline prompt or panel for a separate toolbar. Compact shows the repo and a shortened branch for Pan worktrees. Hover over either label for its full value.
- **compose** — type `/` to discover Pan commands and the selected agent’s skills. Tab completes a suggestion. Use `//name` for a provider command that shares a name with Pan. Paste, drop or pick images locally. The app saves imported images under `$PAN_HOME/desktop/attachments`. Each session has a draft. You can switch sessions and send a message while another agent starts. Prompt history lasts until the window closes.
- **workflows** — open the chooser for ask, consult, handoff, panchestrator, image generation and shell commands. Ask replies can be kept, opened as sessions or discarded. Consult delivers peer answers to the source session. A line starting with `!` runs on the connected host in the prompt’s folder. The output panel streams progress and supports cancellation and expansion. If the connection drops before a reply, check the result before resending. Pan restores the command if the draft is still empty.
- **follow** — click the waiting count to jump to a request. The Dock badge counts pending requests. Enable “notify when waiting” in settings for background alerts. Alerts identify the provider and a short session ID. Click an alert while Pan is running to open the requesting session. If a dialog has unsaved edits, Pan waits for you to finish or dismiss it first. macOS notification settings control alerts and badges. Your messages and assistant reply dividers show local time (`HH:MM:SS`) on the right when available. Hover over a time for the full date. Messages and replies render Markdown, including tables and task lists. Raw HTML stays inert and remote images are never fetched. Hover over a source link to see its full path. In local sessions, click the filename to open VS Code at the cited line and column. Threads follow new replies automatically. Scroll up to read older messages without losing your place. Return to the bottom, click **latest** or **new output**, or send a message in that thread to resume following. Search the full transcript, open a timeline step or copy the original Markdown. In the timeline, click a tool run or press Enter to inspect its calls. Press `e` or click “tool calls” to switch the whole timeline. Click the session ID in the title bar to copy the full ID. The title bar’s more menu includes usage, host settings and actions for the current session, including launching in Terminal or Rex locally.
- **host & mcp** — set session permissions, worktree defaults, ask, image and web search providers, handoff and consult limits, and panchestrator and handyman defaults in settings, and add, edit, reset or remove `mcpServers` relays in the **mcp** tab. Changes apply immediately and persist in the local Pan config. The appearance tab controls the desktop session refresh interval. Keep-awake controls affect the daemon. To connect over SSH, launch with `PAN_DESKTOP_HOST=home-macbook pan --desktop` using an [SSH alias](#remote-host). The desktop starts in the remote home directory. Use `/cd` to change it. Host defaults and MCP servers are read-only there. Local attachments, opening the native CLI or editor and revealing generated files in Finder require a local host.

| shortcut                        | action                                                 |
| ------------------------------- | ------------------------------------------------------ |
| `Cmd+,`                         | settings, host and keybindings                         |
| `Cmd+Shift+P`                   | search actions and see active shortcuts                |
| `Cmd+P`                         | switch sessions, or type `>` to search actions         |
| `Cmd+N` / `Cmd+B` / `Cmd+R`     | new session, toggle sidebar, refresh                   |
| `Cmd+L` / `Cmd+Shift+F`         | focus prompt or filter sessions                        |
| `Cmd+[` / `Cmd+]`               | back or forward                                        |
| `Opt+J` / `Opt+K`               | next or previous session or category                   |
| `Opt+-`                         | expand or fold a category or sub-sessions              |
| `Opt+Space` / `Opt+D` / `Opt+0` | mark, archive or restore, curate                       |
| `Cmd+K` / `Opt+Cmd+P`           | workflows or panchestrator                             |
| `Cmd+Shift+J` / `Cmd+.`         | run a shell command or interrupt a session             |
| `Ctrl+R` / `Opt+Shift+E`        | prompt history or enhance draft                        |
| `Cmd+Shift+A` / `Opt+P`         | attach an image or cycle permissions                   |
| `Ctrl+G` / `Ctrl+Y` / `Ctrl+N`  | next waiting request, accept or deny                   |
| `Cmd+F` / `Opt+T` / `Cmd+E`     | find in transcript, timeline, expand or collapse steps |
| `Cmd+Shift+C`                   | copy last reply                                        |
| `Opt+U` / `Opt+Cmd+T`           | toggle usage or choose an Overload theme               |

Use the arrow keys and Enter in the palette. Escape closes it. Appearance changes apply immediately and persist in the desktop app.

Pan creates `$PAN_HOME/desktop/keybindings.json` (normally `~/.pan/desktop/keybindings.json`) on first launch. Edit it in settings and save with `Cmd+S`, or edit it externally and return to Pan to reload it. Missing entries use [the defaults](desktop/default-keybindings.json). For example, `{"session.new":"Cmd+J","session.refresh":""}` remaps new session and disables the refresh shortcut. Each binding takes one keystroke. Invalid or conflicting entries keep the last valid shortcuts active.

For a local development build, run `bun run --cwd desktop build`. This prepares the Electrobun 2 SDK for desktop linting and type checks. Run `bun check` inside `desktop/` to check the app. From the repository root, run `bun test ./desktop/test/{view,workspace,composer,sidebar,thread,workflows,files,notifications,requests,shutdown}.e2e.ts` with Google Chrome installed. After building on macOS, `bun test ./desktop/test/native.e2e.ts` opens a temporary copy of the app twice to exercise WebKit, launch controls, file previews, native RPC, navigation restrictions, window restoration and shutdown. Both suites use temporary hosts and fake providers.

### Component releases

`bun run build:release` builds all three Apple Silicon artifacts locally. Pass `core`, `tui` or `desktop` to build one. Run `bun test ./desktop/test/install.e2e.ts` against the full build to exercise installation in temporary homes.

`bun run release patch` advances all three components together under `vX.Y.Z`. Pass a component to advance it independently. For example, `bun run release patch desktop` creates `vX.Y.Z-desktop`. The other targets use `vX.Y.Z-core` and `vX.Y.Z-tui`. Add `--dry-run` to check the tag on main without publishing. For a single-component release, the script uses the GitHub CLI to check that the other pinned releases have finished publishing before it pushes.

Publish a joint release before the first component suffix tag. The installer bundled in core 0.21.0 needs a plain `vX.Y.Z` tag to pick up the new updater through `pan update`. If you missed the joint release and see an invalid release tag error, rerun the curl installer once.

Each release publishes `install.sh`, `versions.json` and the changed artifacts with SHA-256 checksums. The manifest pins all three artifact tags. CI tests the combination with the other components downloaded from their published tags. The installer reads the latest published manifest once per install. Set `PAN_VERSION` to a release tag containing a manifest to pin a snapshot for the installer or an explicit update. First-use downloads follow the latest manifest. The launcher runs its bundled installer. Rerun the curl installer to pick up installer changes directly.

### Remote host

`pan --host ALIAS` (or `pan tui --host ALIAS`, `--host=ALIAS`) runs the TUI here and the host and agents on `ALIAS`, an existing alias of the system `ssh` (batch mode: keys or an agent, no password prompts). Only the TUI accepts `--host` as an option. To include it in a prompt, use `pan new -- document --host`.

- The remote machine needs a running pan host (`pan serve`, or a session command there) with a compatible protocol, with `pan` in `~/.pan/bin`, `~/.local/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin` or the login `PATH`.
- `pan discover` over SSH returns the host's port, version and token; the TUI then talks to it through its own loopback forward (`ControlMaster=no`, `ControlPath=none`, `ControlPersist=no`, so a shared connection can't keep it alive). The token stays in memory. Quitting closes the forward; remote sessions keep running. A failed connection never starts a local host.
- Folders and Git are the host's: the TUI starts in the remote home, `/cd` resolves there (a missing folder keeps the current one), and `folder@branch` shows the remote branch. `!COMMAND` runs on the host; its panel names the alias (`[ALIAS] $ …`).
- Settings: `permissions` and `panchestrator` come from the host; `/settings` shows the host's rows read-only. Only `composerStyle`, `panLocation`, `listRefreshMs` and `filter` are saved to this machine's `config.json`. Categories aren't saved.
- Not supported (each says so): file drops, clipboard images, `o` native CLI, `O` Rex panes, `/editor`.
- Connection, in the status line (the terminal title names the alias): `⇄ ALIAS · connected`, `⚠ ALIAS · syncing…` while a reconnect reloads, `⚠ ALIAS · reconnecting…`, `✗ ALIAS · disconnected`. Until connected and synced, sends, approvals and other host actions are blocked and the draft stays.
  - Reconnecting: transient failures retry with backoff (200 ms to 5 s), rediscovering the port and token, so a restarted host is found again; the protocol is checked, then sessions, prompts and the open transcript reload.
  - Disconnected: a rejected SSH host key or login, a missing remote pan or an incompatible protocol stops retrying and shows the cause; `r` in the list retries. For a protocol mismatch, update the remote core or the local client.
  - A send whose connection drops before the host replies shows `Delivery unknown` (`Not sent` if it never left); the draft stays and nothing is resent automatically.

### Dev

```sh
bun run lint && bun run fmt
bun test test/core.e2e.test.ts               # offline, fake providers
bun test test/tui.unit.test.ts test/tui.render.test.ts test/tui.pty.test.ts   # TUI: pure, in-process, PTY
bun test test/remote.e2e.test.ts             # pan --host over a fake ssh to an in-process host
PAN_LIVE=1 bun test test/live.e2e.test.ts # real CLIs, tiny prompts
bun run gen:codex                            # regenerate codex app-server types after a codex upgrade
```
